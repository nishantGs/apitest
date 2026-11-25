# How to Collaborate in apitest

This guide explains how your team can work together on shared API collections: sharing collections, inviting teammates, tracking changes and test runs, and keeping secrets private.

The screenshots show the real app. In the examples:

- **Ada** is the team lead.
- **Sam** is a teammate using another computer.

You can collaborate in two ways: through a team workspace hosted on your own server, or through a Git repository. You can also use both together.

## Choose how your team collaborates

| | Team workspace | Git repository |
|---|---|---|
| **Setup** | Someone runs the apitest server once. | Use an existing repository. |
| **Sharing** | Select **Share** and enter a colleague's email. | Teammates clone the repository. |
| **Receiving changes** | Changes sync automatically, usually within a second or two. | Changes arrive when you pull. |
| **Editing the same request** | The request is locked while someone edits it. | Git may report a merge conflict. |
| **Presence and team runs** | Supported. | Not available. |
| **Offline work** | Supported; pending changes sync when you're back online. | Supported. |

**Your secrets stay on your computer with either approach.** Teammates receive the names of secret variables, not their values, and enter their own values locally.

## Contents

1. [Before you start](#1-before-you-start)
2. [Share a collection](#2-share-a-collection)
3. [Join a shared workspace](#3-join-a-shared-workspace)
4. [Work together](#4-work-together)
5. [Manage members and stop sharing](#5-manage-members-and-stop-sharing)
6. [Collaborate through Git](#6-collaborate-through-git)
7. [Questions and troubleshooting](#7-questions-and-troubleshooting)

---

## 1. Before you start

*This setup is usually done once by the person responsible for apitest at your company.*

### Set up the team server

1. **Run the apitest server.**  
   The server runs on your own infrastructure; apitest does not provide a hosted cloud service. A small VM is sufficient. See [Self-hosting the sync server](../deploy/README.md) for instructions using Docker Compose or plain Node.js. No database installation is required.

2. **Configure email (optional).**  
   Set `APITEST_SMTP_URL` and `APITEST_MAIL_FROM` to send invitation emails automatically. Without these settings, users can copy invitation links and send them manually.

   To test the email configuration, run:

   ```bash
   node apps/server/dist/index.js --test-mail you@company.com
   ```

3. **Configure Google or Microsoft sign-in (optional).**  
   This lets teammates join the workspaces they were invited to as soon as they sign in with their work account. They won't need to paste an invitation link.

4. **Build the desktop app with your server address configured.**  
   This means teammates only need to sign in; they don't need to enter the server address themselves.

   ```powershell
   $env:MAIN_VITE_APITEST_SERVER = 'https://apitest.yourcompany.com'; npm run desktop:dist
   ```

   Share the installer from `apps/desktop/release/` with your team.

5. **Create the first account** on the new server.  
   This account can invite the rest of the team.

---

## 2. Share a collection

### Sign in

1. Open apitest.
2. Click **Sign in** in the top-right corner.
3. Choose a sign-in method:
   - **Sign in with Google**
   - Microsoft or your company's SSO, if configured
   - Email and password

![Sign in: the team's server is already filled in](images/collab/01-sign-in.png)

If you sign in with Google, your browser opens. Complete the sign-in there, and the desktop app picks up your session automatically. Your session is stored in encrypted form on this computer.

### Share the collection

1. Open the collection you want to share.
2. Click **Share** next to the collection name at the top of the sidebar.
3. Select an existing team workspace, or choose **+ New team workspace…** and enter a name.
4. Click **Share**.

![Share: put the collection in a team workspace](images/collab/02-share.png)

The collection is now stored on the server and linked to this local folder. From this point on, your saves sync automatically.

> **Important:** Everyone in a workspace can see all collections in that workspace. Create separate workspaces for different teams or projects when access needs to be separated.

### Personal workspace vs. team workspace

**Keep in My Workspace** stores the collection on the server for your own use—for example, so you can access it from both your laptop and desktop.

Every account has a **My Workspace**, and other people cannot be invited into it.

To share a collection that is currently in your personal workspace, select **Share → Move and share**.

### Invite teammates

1. In the Share dialog, find **Invite people**.
2. Enter your colleague's email address.
3. Choose **Can edit** or **Can view**.
4. Click **Invite**.

![Invite people: the invitation is emailed](images/collab/03-invite.png)

#### Workspace roles

| Role | Permissions |
|---|---|
| **Can view** (viewer) | Can open and run collections and see changes as they happen. Any edits they make remain on their own computer. |
| **Can edit** (editor) | Can also modify requests, environments, and examples. |
| **Owner** | Can invite people, change roles, and remove members. |

#### What happens after you send an invitation?

- **The colleague already uses apitest with Google or Microsoft, or has joined a workspace before:** They are added immediately and receive an email notification.
- **The colleague is new to apitest:** They receive an invitation email. If your server is not configured to send email, select **Copy link** and send the invitation link yourself.

![The invitation email](images/collab/04-invitation-email.png)

---

## 3. Join a shared workspace

In this example, Sam installs apitest and signs in using the email address that received the invitation.

Because Sam signs in with Google, the invited workspace appears automatically under **Shared with you**.

![The teammate's welcome screen: the shared collection is waiting](images/collab/05-teammate-welcome.png)

### If you use email and password

Instead of signing in with Google or Microsoft:

1. Open the **Shared** section.
2. Click **Paste an invitation link**.
3. Paste the link from your invitation email.

You can also paste the invitation link while creating your account.

### Open the shared collection

Click the collection to open it.

- **First time:** apitest downloads it to `Documents\apitest\<workspace>\`.
- **After the first time:** The same action opens the existing local folder.
- **Download icon (⤓):** Indicates that the collection is not yet on this computer.

![Opened: a normal collection folder, kept in step with the team](images/collab/06-teammate-opened.png)

The collection is a normal folder on your computer. The Runner, CLI, and Git continue to work with it as usual.

**Secret values are not downloaded.** Open **⚙ Variables** and enter your own values for secret variables such as passwords and API keys.

---

## 4. Work together

### Changes sync automatically

You do not need to upload or download changes manually.

When Sam saves a request, the change appears in Ada's app within a second or two, along with a notification.

Only changed requests are sent. **Your unsaved edits are never overwritten.**

![Sam's change arrives in Ada's app](images/collab/07-change-arrives.png)

### See when someone is editing a request

When a teammate edits a request, that request is **locked for everyone else**.

Other teammates will see:

- A lock icon (🔒) and the editor's name in the sidebar.
- The request in read-only mode.

You can still read and send the request, but you cannot edit it until the lock is released.

The lock disappears when the editor saves or discards their changes.

![A request Sam is editing: read-only for Ada, with his name](images/collab/08-edit-lock.png)

**Editing different requests at the same time is fine.** Changes to separate requests are both kept.

### See who's viewing a collection

apitest shows which teammates are currently viewing the collection:

- Teammates' initials appear next to the request they have open.
- Their initials also appear next to **Share** while they have the collection open.
- If someone else is viewing a request, you'll see **Also here: <name>** above its URL.

![Who is viewing what](images/collab/09-presence.png)

### View team runs

When you run a shared collection in the **Runner**, the results are shared with the workspace by default.

To keep a run private, untick **Share results with <workspace>** before running it.

The **Team runs** view lets everyone see:

- Who ran the collection.
- When it was run.
- Which environment was used.
- Which requests failed.

Select a run to see its details.

![Team runs: Ada's run, seen in Sam's runner](images/collab/10-team-runs.png)

#### What information is included in a shared run?

Shared run records include:

- Request names
- URLs
- Status codes
- Execution times
- Failure messages

They **never include response bodies, headers, or secret values**.

### Work offline or when changes are delayed

If apitest cannot send a change immediately, the change is not lost. A status bar shows how many changes are waiting and why. The app sends them automatically when possible.

Changes may be waiting because:

- **You're offline:** Changes sync when you reconnect.
- **Someone else is editing the same request:** Your change is sent after theirs. The last save wins.
- **You're a viewer:** Your edits remain on your computer and are not sent to the workspace.

---

## 5. Manage members and stop sharing

### Manage workspace members and roles

Open **Workspaces** in the top-right corner to see all the workspaces you belong to.

Workspace owners can:

- Change members' roles.
- Remove members.
- View pending invitations.
- Withdraw invitations that are still open.

Any member can leave a workspace. However, a workspace must always have at least one owner.

![Members and roles](images/collab/11-members.png)

### Stop sharing a collection

Select **Share → Stop sharing…** to turn the shared folder back into a normal, local collection.

The files and their IDs stay the same; the collection simply stops syncing with the workspace.

You can also select **Also delete it from <workspace>**:

- **Selected:** Removes the collection from the workspace for everyone. This option is available to editors and owners.
- **Not selected:** Stops sharing from your folder, but leaves the collection available in the workspace for other members.

![Stop sharing](images/collab/12-stop-sharing.png)

---

## 6. Collaborate through Git

If your team stores collections in a Git repository, apitest can display Git status and check your changes before you commit.

**apitest does not commit, pull, or push changes for you.** Continue using your usual Git tool.

For the complete setup—including a pre-commit hook and CI—see [Working as a team with git](GIT.md).

### Understand the Git status in apitest

Below the collection name, apitest displays:

- The current branch.
- Commits waiting to be pushed (↑).
- Commits waiting to be pulled (↓).
- The number of changed files.

Changed requests have one of these markers:

| Marker | Meaning |
|---|---|
| **M** | Modified file |
| **+** | New file |
| **!** | Merge conflict |

Click the Git status line to open the **Git** dialog. It lists changed files and provides **Check before commit**.

![The Git dialog and the commit check](images/collab/13-git.png)

### Check changes before committing

**Check before commit** is also available through the `apitest check` command. You can run it manually or use it in a pre-commit hook.

It checks that computer-specific or unsafe content is not committed, including:

- `.apitest/` files containing local values, secrets, and tokens.
- Secret values pasted directly into a request.
- Files containing Git merge-conflict markers.

The check identifies the affected file and variable, but **never displays the secret value**.

In the screenshot, the check finds an older environment file that still contains a password. Opening and saving that environment in apitest moves the value to your computer.

After you run `git pull`, switch branches, or commit using your Git tool, apitest updates automatically. You do not need to restart the app.

### Resolve merge conflicts

If a Git pull leaves conflict markers in a request file, apitest reports the conflict and skips that file rather than partially reading it.

![A merge conflict is reported](images/collab/14-merge-conflict.png)

To resolve the conflict:

1. Open the affected file in your editor.
2. Keep the lines you want to retain.
3. Remove the conflict markers:
   - `<<<<<<<`
   - `=======`
   - `>>>>>>>`
4. Save the file.
5. Finish the merge using Git.

The request becomes available in apitest again as soon as the file is saved.

---

## 7. Questions and troubleshooting

### Do my secrets go to the server or into Git?

No. Secret values, local values, OAuth tokens, and cookies are stored in the collection's `.apitest/` folder on your computer.

That folder is never synced and is ignored by Git. Each teammate enters their own secret values.

### My teammate signed in but cannot see the workspace. What should they do?

They must sign in using the same email address that received the invitation.

If they use email and password, they should open **Shared → Paste an invitation link** and paste the invitation link.

Invitations:

- Can be used only once.
- Expire after 7 days.
- Can be reissued by a workspace owner.

### The invitation email did not arrive. What should I check?

The Share dialog indicates whether the invitation email was sent.

If it was not sent, the dialog explains why and provides a link you can copy and send manually.

The person responsible for the server can also test the mail configuration using the `--test-mail` command described in [Before you start](#1-before-you-start).

### Can I share one collection without sharing the whole workspace?

Sharing permissions apply to the entire workspace.

To share only one collection with someone, create a separate workspace for that collection using **Share → + New team workspace…**.

### Two people edited the same request. What happens?

The edit lock normally prevents this: the second person sees the request in read-only mode.

If both people edit while one is offline, the last save wins for that request. If the collection is also stored in Git, you can use its history to recover an earlier version.

### Can I use a team workspace and Git together?

Yes. A shared collection is still a normal folder, so it can also be stored in a Git repository.

For example, your team can collaborate through a workspace day to day and commit milestones to Git.

### I'm a viewer and I edited something. Why can't anyone else see it?

Viewers cannot send edits to the shared workspace. Your changes remain on your computer.

Ask a workspace owner to change your role to **Can edit**. Your local edits can then be sent to the workspace.

---

*Screenshots are generated automatically from the real app using two app windows and an in-memory server. After making UI changes, run:*

```bash
npm run build
npm run docs:collab-screenshots -w @apitest/desktop
```
