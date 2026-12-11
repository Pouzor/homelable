# Git Sync

Git sync pushes your documentation and diagrams to a git repository you own, and
can [restore](#restore) them from it. It only needs **write access to that one
repository**. This page shows how to get a credential on GitHub and GitLab, how
to set it in `.env`, and how a restore works.

> 🔒 **Server-dependent feature**: it needs the Homelable backend and is hidden in
> the standalone build.

> ⚠️ Documents can contain internal addresses and credentials. **Use a private
> repository.**

## What is pushed

| Path | Content |
|---|---|
| `Documentation/` | One `.md` per document, and the uploads they embed in `_media/` |
| `Diagrams/<name>/` | `design.json`, `canvas.json` or `rack.json`, floor plan, uploaded icons |
| `Inventory/` | `devices.json` and `links.json` — the Device Inventory and the links between devices |
| `.homelable/` | `manifest.json` (path → id), `documents.json` (every document field but the body), `designs.json`, `history/` (each document's revisions), `settings.json` (what Settings saved: intervals, scan ranges, import toggles) |

Nothing from `.env` is pushed — these credentials included. Everything else is,
except live state (online status, last seen, response time, link quality), so a
sync with nothing edited commits nothing.

### Masking passwords

`GIT_SYNC_MASK_PASSWORDS=true` pushes the password of any `user:password@` URL
(for instance a check target with a login in it) as `***` in the
diagrams, the inventory and `documents.json`. Document bodies and their history
go out as written. The manifest records it in `redactions`, so a restore from
that backup warns that those passwords are not in it.

Upgrading from an older version keeps every file already in the repository
byte for byte: the first sync after it only adds the new files.

---

## Which credential?

| | HTTPS + token | SSH + deploy key |
|---|---|---|
| Scope | Whatever the token is granted (limit it to one repo) | Always exactly one repository |
| Expires | Yes, on GitHub and GitLab (renew it) | No |
| Setup | Paste one value into `.env` | Generate a key and mount it into the container |
| Works behind a proxy that only allows 443 | Yes | Only if the host offers SSH on 443 |

Both are fine. A token is quicker to set up. A deploy key never expires and can't
reach any other repository.

Before you start, create the repository (it can be empty) and decide which branch
to push to (default `main`).

---

## GitHub

### Option A: fine-grained personal access token (HTTPS)

1. Go to **Settings → Developer settings → Personal access tokens → Fine-grained
   tokens → Generate new token**
   (<https://github.com/settings/personal-access-tokens/new>).
2. **Token name**: `homelable`. **Expiration**: pick a date and note it, because
   the sync fails once the token expires.
3. **Resource owner**: your account, or the organisation that owns the repository.
   An organisation may need to approve the token first.
4. **Repository access → Only select repositories** → pick the repository.
5. **Permissions → Repository permissions → Contents → Read and write**.
   GitHub adds *Metadata: Read-only* on its own. Nothing else is needed.
6. **Generate token**, then copy it (`github_pat_…`). GitHub only shows it once.

```env
GIT_SYNC_REPO_URL=https://github.com/you/homelab.git
GIT_SYNC_BRANCH=main
GIT_SYNC_TOKEN=github_pat_xxxxxxxxxxxxxxxx
```

GitHub ignores the username sent with a token, so leave `GIT_SYNC_USERNAME`
unset. A classic token (`ghp_…`) with the `repo` scope also works, but it can
write to **every** repository you have access to, so prefer a fine-grained token.

If the branch is protected (*Settings → Branches* or *Rules*), allow pushes from
your account, or point `GIT_SYNC_BRANCH` at a branch that isn't protected.

### Option B: deploy key (SSH)

1. Generate a key with no passphrase (the sync runs without anyone there to type
   one):

   ```bash
   ssh-keygen -t ed25519 -N "" -C "homelable git sync" -f git-sync-key
   ```

2. In the repository: **Settings → Deploy keys → Add deploy key**. Paste
   `git-sync-key.pub`, and **tick "Allow write access"**.
3. Set it up as described in [Installing the SSH key](#installing-the-ssh-key) below, then:

```env
GIT_SYNC_REPO_URL=git@github.com:you/homelab.git
GIT_SYNC_BRANCH=main
GIT_SYNC_SSH_KEY=/app/data/git-sync-key
```

---

## GitLab

The same steps apply to gitlab.com and to a self-hosted GitLab (use your own host
name in the URLs).

### Option A: project access token (HTTPS), recommended

A project access token only reaches one project. It needs GitLab Premium on
gitlab.com, but is free on self-managed instances. If you can't create one, use
Option B.

1. In the project: **Settings → Access tokens → Add new token**.
2. **Token name**: `homelable`. Set an **expiration date** (GitLab requires one,
   up to a year by default).
3. **Role**: **Developer** is enough for an unprotected branch. Use
   **Maintainer** to push to a protected branch (like `main`, by default), or
   allow Developers to push under *Settings → Repository → Protected branches*.
4. **Scopes**: **`write_repository`** only.
5. **Create project access token** and copy it (`glpat-…`).

```env
GIT_SYNC_REPO_URL=https://gitlab.com/you/homelab.git
GIT_SYNC_BRANCH=main
GIT_SYNC_TOKEN=glpat-xxxxxxxxxxxxxxxx
```

GitLab accepts any non-empty username with a token, so the default `git` works.

### Option B: personal access token (HTTPS)

**User settings → Access tokens → Add new token**
(<https://gitlab.com/-/user_settings/personal_access_tokens>), scope
**`write_repository`**, with an expiration date. Set it the same way as Option A.
It reaches every project you can push to, so keep it to this one use.

### Option C: deploy key (SSH)

1. Generate the key as in the GitHub section (`ssh-keygen -t ed25519 -N "" …`).
2. In the project: **Settings → Repository → Deploy keys → Add new key**. Paste
   the `.pub` file, and **tick "Grant write permissions to this key"**.
3. A deploy key can't push to a protected branch unless you allow it under
   *Settings → Repository → Protected branches → Allowed to push and merge*. You
   can also use a branch that isn't protected.
4. Install the key as described in [Installing the SSH key](#installing-the-ssh-key), then:

```env
GIT_SYNC_REPO_URL=git@gitlab.com:you/homelab.git
GIT_SYNC_BRANCH=main
GIT_SYNC_SSH_KEY=/app/data/git-sync-key
```

> GitLab **deploy tokens** can't push (they are read-only for repositories). Use
> a deploy key or an access token instead.

---

## Installing the SSH key

The backend has to be able to read the private key. With Docker Compose, the
simplest way is to put it on the backend's data volume:

```bash
docker compose cp git-sync-key backend:/app/data/git-sync-key
docker compose exec backend chmod 600 /app/data/git-sync-key
```

You can also bind-mount it in `docker-compose.yml`
(`- ./git-sync-key:/app/data/git-sync-key:ro`). On a bare-metal or LXC install,
store it anywhere the backend user can read it and set `GIT_SYNC_SSH_KEY` to that
path. SSH refuses keys that other users can read, so keep it at `chmod 600`.

On the first sync, Homelable records the server's host key in
`<data>/git-sync-known_hosts`. If that key changes later, the sync fails instead
of trusting the new key. If the change is legitimate (you moved the server),
delete that file.

---

## Apply and test

1. Restart the backend so it picks up `.env` (`docker compose up -d backend`).
2. Open **Settings → Git sync**. It shows the repository, the branch, the folder
   and the auth method it detected (*HTTPS token* or *SSH key*).
3. Click **Sync now** (or the **Sync** button in the header). A success toast
   shows the short commit hash.

---

## Restore

**Settings → Git sync → Restore from git…** reads the latest commit of the
branch and compares it with this instance. Nothing changes until you click
**Apply**.

### On a fresh instance

When the instance holds nothing yet (no document, no inventory, no canvas with a
node or a rack), the modal lists what the backup contains and offers **Restore
everything**. This is the way to move Homelable to a new server: set the same
`GIT_SYNC_*` variables in its `.env`, start it, and restore.

### On an instance with data

Each kind of data gets one row, with how many items are only in git, changed,
only here, and unchanged:

| Row | What it covers |
|---|---|
| Diagrams | Network and electrical canvases: nodes, links, layout |
| Racks | Rack canvases: racks, mounted gear, cables |
| Canvas styles | The theme and custom style of each canvas |
| Documents | Bodies and settings of every document |
| Document history | Earlier versions of each document |
| Device inventory | Devices, and the links discovered between them (one item) |
| Media files | Uploaded images |
| Settings | What Settings saved: intervals, scan ranges, import toggles |

Set a row to **Keep local** (the default) or **Use git**. Expand it to set single
items the other way. With **Use git**, items only in git are added and changed
items are overwritten. Items only here are kept unless you tick **Remove what
exists only here**. The footer counts what Apply will write and remove.

A few rules hold whatever you choose:

- **Media files** are only ever added, never overwritten or removed.
- **Settings** are merged over the local ones: a key the backup does not have
  keeps its local value. `.env` is never touched.
- **Masked passwords** (`***`, see [Masking passwords](#masking-passwords))
  never overwrite a real local value; a new item comes back without its
  password. The modal warns when the backup was masked.
- An item that would clash with a different local one (same device IEEE address,
  a second document for the same device, a second homepage) is **skipped** and
  listed in the warnings.
- Links that no longer point anywhere (a document linked to a deleted node, a
  rack mount on a removed device) are cleared after the restore.
- An older backup without `Inventory/` rebuilds the devices its diagrams use from
  the nodes in `canvas.json`.

### Safety

Before writing anything, the backend copies the database to
`<data>/backups/homelab-<UTC date>.db`. The result screen shows the path. To undo
a restore, stop the backend, put that file back as `homelab.db`, and start it
again. These copies are never deleted automatically.

The whole restore runs in one transaction: if anything fails, nothing is
written. A sync and a restore never run at the same time: the second one is
refused until the first is done.

Click **Reload Homelable** when it is done. Unsaved changes on the open canvas
are not part of the comparison and are lost on the reload; the modal warns about
them.

---

## Troubleshooting

| Error | Cause / fix |
|---|---|
| `Authentication failed` / `403` / `HTTP Basic: Access denied` | Token wrong or expired, missing *Contents: write* (GitHub) or `write_repository` (GitLab), or the token doesn't cover this repository. |
| `protected branch` / `GH006` / `pre-receive hook declined` | The branch is protected: allow the token's user or the deploy key to push, or sync to another branch. |
| `Permission denied (publickey)` | The deploy key wasn't added to this repository, or the backend can't read `GIT_SYNC_SSH_KEY` (check the path inside the container and `chmod 600`). |
| `The key you are authenticating with has been marked as read only` | The deploy key was added without write access. Edit it and tick write access. |
| `Host key verification failed` | The server's host key changed since the first sync. Check why, then delete `<data>/git-sync-known_hosts`. |
| `The remote branch moved during the sync` | Someone pushed while the sync was running. Click Sync again. |
| `Nothing to restore: the branch … does not exist yet` | Nothing was ever synced to this branch, or `GIT_SYNC_BRANCH` names another one. |
| `The repository holds no Homelable backup` | The repository or `GIT_SYNC_PATH` doesn't point at a Homelable sync. |
| `Unsupported backup format` | The backup was made by a newer Homelable. Update this instance first. |
| `The backup changed since the preview` | A sync ran between the preview and Apply. Click **Read again**. |
| `A git sync or restore is already running` | Wait for it to finish, then retry. |

The token is never written to disk by Homelable, never shown in the UI and never
logged. It is sent to git through an environment variable for each push and
removed from any error message.

## Rotating a credential

Create the new token or key, update `.env` (or replace the key file), then restart
the backend. After that, revoke the old token or key on GitHub/GitLab. Nothing
else needs to change.
