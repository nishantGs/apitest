# How to collaborate in apitest

This guide shows how a team works on the same API collections: sharing them, inviting people, seeing each other's changes and runs, and keeping secrets private. The screenshots come from the real app. **Ada** is the team lead and **Sam** is a teammate on another computer.

There are two ways to work together, and you can mix them:

| | **A workspace on your team's server** (like Postman) | **A git repository** |
| --- | --- | --- |
| Setup | Someone runs the apitest server once | A repository you already have |
| Sharing | **Share** → type a colleague's email | They clone the repository |
| Changes | Arrive by themselves within a second or two | When you pull |
| Editing the same request | Locked while someone edits it, with their name | Merge conflicts, which you resolve |
| Who's looking, team runs | Yes | No |
| Works offline | Yes: changes wait and are sent later | Yes |

**Secrets never leave your computer** either way. Teammates get a secret variable's name without its value and fill in their own.

**Contents**
1. [Before you start](#1-before-you-start)
2. [Share a collection](#2-share-a-collection)
3. [Your teammate joins](#3-your-teammate-joins)
4. [Working together](#4-working-together)
5. [Members, roles and stopping sharing](#5-members-roles-and-stopping-sharing)
6. [Working together through git](#6-working-together-through-git)
7. [Questions and troubleshooting](#7-questions-and-troubleshooting)

---

## 1. Before you start

*For whoever sets apitest up for the team; it's done once.*

1. **Run the apitest server.** It runs on your own machines; there is no apitest cloud. A small VM is enough. See [Self-hosting the sync server](../deploy/README.md) (Docker Compose, or plain Node with no database to install).
2. **Optional: email.** With `APITEST_SMTP_URL` and `APITEST_MAIL_FROM` set, invitations are emailed. Without them, people copy the invitation link and send it themselves. To check the settings, send yourself a test email: `node apps/server/dist/index.js --test-mail you@company.com`.
3. **Optional: Google or Microsoft sign-in.** With it, a teammate who signs in with their work account joins the workspaces they were invited to straight away, with no link to paste.
4. **Build the app with your server built in**, so people only have to sign in:
   ```powershell
   $env:MAIN_VITE_APITEST_SERVER = 'https://apitest.yourcompany.com'; npm run desktop:dist
   ```
   Share the installer from `apps/desktop/release/` with your team.
5. **Create the first account** on the new server. That person can invite everybody else.

---

## 2. Share a collection

### Sign in

Click **Sign in** (top right). With the server built in, you only choose how to sign in: **Sign in with Google** (or Microsoft, or your company's SSO), or email and password.

![Sign in: the team's server is already filled in](images/collab/01-sign-in.png)

Signing in with Google opens your browser. Finish there, and the app picks it up by itself. Your session is stored encrypted on this computer.

### Share

Open your collection and click **Share**, next to its name at the top of the sidebar. Pick a team workspace, or **+ New team workspace…** and give it a name. Then click **Share**.

![Share: put the collection in a team workspace](images/collab/02-share.png)

The collection is now on the server, and this folder stays linked to it: from now on your saves go up by themselves. **Everyone in a workspace sees all of its collections**, so make one workspace per team or project.

> **Keep in My Workspace** puts the collection on the server for you alone, for example to have it on your laptop and your desktop. Every account has **My Workspace**, and nobody else can be invited into it. To share a collection from there later, use **Share → Move and share**.

### Invite your team

In the same dialog, under **Invite people**, type a colleague's email, choose **Can edit** or **Can view**, and click **Invite**.

![Invite people: the invitation is emailed](images/collab/03-invite.png)

| Role | Can |
| --- | --- |
| **Can view** (viewer) | Open the collections, run them, see changes as they happen. Their own edits stay on their computer. |
| **Can edit** (editor) | Also change requests, environments and examples. |
| **Owner** | Also invite people, change roles and remove members. |

What happens next depends on your colleague:

- **They already use apitest with Google or Microsoft** (or have joined a workspace before): they are added at once and get an email saying so.
- **Otherwise** they get an invitation email like this one. If your server doesn't send email, click **Copy link** and send the link yourself.

![The invitation email](images/collab/04-invitation-email.png)

---

## 3. Your teammate joins

Sam installs apitest and signs in with the address the invitation went to. He uses **Sign in with Google**, so the workspace is simply there, under **Shared with you**:

![The teammate's welcome screen: the shared collection is waiting](images/collab/05-teammate-welcome.png)

> With an email and password instead, he clicks **Paste an invitation link** under **Shared** and pastes the link from the email. He can also paste it while creating his account.

**One click opens it.** The first time, it's downloaded into `Documents\apitest\<workspace>\`; after that, the same click opens that folder. ⤓ marks collections that aren't on this computer yet.

![Opened: a normal collection folder, kept in step with the team](images/collab/06-teammate-opened.png)

The collection is a normal folder on Sam's disk, so the runner, the CLI and git work on it as usual. **Secrets don't come along:** Sam opens **⚙ Variables** and fills in his own values for the secret variables (passwords, API keys).

---

## 4. Working together

### Changes arrive by themselves

There's nothing to upload or download. When Sam saves a request, it reaches Ada's app within a second or two, with a short notice. Only the requests that changed are sent, and **your unsaved edits are never touched**.

![Sam's change arrives in Ada's app](images/collab/07-change-arrives.png)

### Someone is editing

While someone edits a request, it's **locked for everyone else**: the sidebar shows 🔒 and their name, and the request opens read-only, though you can still read and send it. The lock goes away when they save or drop their edits.

![A request Sam is editing: read-only for Ada, with his name](images/collab/08-edit-lock.png)

Two people changing *different* requests at the same time is fine: both changes are kept.

### See who's here

Teammates' initials show next to the request they have open, and next to **Share** while they have the collection open. A request someone else is looking at says **Also here: <name>** above its URL.

![Who is viewing what](images/collab/09-presence.png)

### Team runs

When you run a shared collection in the **Runner**, the results are shared with the workspace. Untick **Share results with <workspace>** to keep a run to yourself. Everyone sees **Team runs**: who ran what, when, with which environment, and what failed. Click a run for its details.

![Team runs: Ada's run, seen in Sam's runner](images/collab/10-team-runs.png)

A shared run holds request names, URLs, status codes, times and failure messages. **Never response bodies, headers or secret values.**

### Offline, and other things that can wait

If a change can't be sent right away, it isn't lost. A bar says how many changes are waiting and why, and the app sends them by itself later. That happens when:
- you're **offline** (they go when you're back)
- someone else is **editing** that request (yours goes after theirs: the last save wins)
- you're a **viewer** (your edits stay on your computer)

---

## 5. Members, roles and stopping sharing

### Members and roles

**Workspaces** (top right) shows every workspace you're in. Owners change roles there, remove people, and see or withdraw open invitations. Anyone can leave a workspace; a workspace always keeps at least one owner.

![Members and roles](images/collab/11-members.png)

### Stop sharing

**Share → Stop sharing…** turns the folder back into a normal collection: the same files and the same ids, it just stops syncing. Tick **Also delete it from <workspace>** to remove it for everyone (editors and owners only). Without that, it stays in the workspace for the others.

![Stop sharing](images/collab/12-stop-sharing.png)

---

## 6. Working together through git

If your team keeps collections in a repository, apitest shows git and checks your commits, but **it never commits, pulls or pushes for you**. Keep using your own git tool. The full setup, including a pre-commit hook and CI, is in [Working as a team with git](GIT.md).

### What you see in the app

Under the collection's name: the branch, commits to push (↑) and to pull (↓), and how many files you changed. Changed requests carry a mark: **M** changed, **+** new, **!** merge conflict. Click the line for the **Git** dialog, with every changed file and **Check before commit**:

![The Git dialog and the commit check](images/collab/13-git.png)

**Check before commit** (or `apitest check` on the command line, for example as a pre-commit hook) makes sure nothing that belongs to your computer gets committed: `.apitest/` (local values, secrets, tokens), a secret value pasted into a request, or a file with merge conflict markers. It names the file and the variable, never the value. In the screenshot it found an older environment file that still has a password in it. Opening and saving that environment in the app moves the value to your computer.

After a `git pull`, a checkout or a commit in your git tool, the app updates by itself; there's no need to restart.

### Merge conflicts

If a pull leaves conflict markers in a request file, the app says so and leaves that file out instead of half reading it:

![A merge conflict is reported](images/collab/14-merge-conflict.png)

Open the file in your editor, keep the lines you want, delete the `<<<<<<<`, `=======` and `>>>>>>>` lines, and save. The request comes back at once. Then finish the merge in git.

---

## 7. Questions and troubleshooting

**Do my secrets go to the server or into git?**
No. Secret values, your local values, OAuth tokens and cookies live in the collection's `.apitest/` folder on your computer. That folder is never synced and ignores itself in git. Teammates fill in their own values.

**My teammate signed in but sees no workspace.**
They must sign in with the address the invitation was sent to. With an email and password, they paste the invitation link (**Shared → Paste an invitation link**). Invitations work once and expire after 7 days; an owner can send a new one.

**The invitation email didn't arrive.**
The Share dialog says whether it was emailed. If not, it shows why and gives you the link to send yourself. Whoever runs the server can check the mail settings with `--test-mail`.

**Can I share just one collection with someone, not the whole workspace?**
Sharing is per workspace. Put that collection in its own workspace (Share → **+ New team workspace…**).

**Two of us edited the same request.**
The lock normally prevents that: the second person sees it read-only. If it happens anyway (one of you was offline), the last save wins for that request. If the collection is also in git, the earlier version is in its history.

**Can I use git and a workspace together?**
Yes. A shared collection is a normal folder, so it can also be in a repository. Many teams share in a workspace day to day and commit milestones to git.

**I'm a viewer and edited something.**
Your edits stay on your computer and are never sent. Ask an owner to make you an editor, and they go up then.

---

*The screenshots are taken automatically from the real app (two app windows, an in-memory server). After UI changes run `npm run build`, then `npm run docs:collab-screenshots -w @apitest/desktop`.*
