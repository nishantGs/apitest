# Working as a team with git

An apitest collection is a folder of plain YAML files, so a git repository is all a team needs to share one. This guide shows how to set that up. Prefer sharing inside the app? See [Working as a team](USAGE.md#10-working-as-a-team).

The app **reads** git and never changes it. It shows the branch, which files you changed and whether something is wrong, but committing, pulling, pushing and merging stay in your own git tool (the command line, VS Code, GitHub Desktop, …).

## What goes into git, and what stays on your computer

| In git (shared) | Only on your computer |
| --- | --- |
| `collection.yaml`, every request file, `folder.yaml` files | `.apitest/local.yaml`: your local values and **secrets** |
| `environments/*.yaml` (shared values; a secret variable without its value) | `.apitest/tokens.json`: OAuth 2.0 tokens |
| saved examples (`<request>.examples/`), script files | `.apitest/cookies.json`, the response cache |

`.apitest/` brings its own `.gitignore`, so you don't need to add anything to the project's `.gitignore`.

A teammate who clones the repository gets every request and environment. For a secret variable they get the name without the value, and they type in their own (**⚙ Variables**, or the environment editor).

## Setting it up

1. Put the collection folder in the repository, for example as `api-tests/` next to your code, and commit it.
2. Teammates clone the repository and choose **Open…** → the `api-tests` folder.
3. Add the commit check as a pre-commit hook (below), so nobody commits a secret by accident.
4. Run the collection in CI (below).

## In the app

When the open collection is in a repository, the sidebar shows the branch and how many files you changed (`⎇ main · 2 changed`). Changed requests carry a mark: **M** changed, **+** new, **!** merge conflict. Click the branch line for the **Git** dialog: every changed file (deleted ones too), commits to push (↑) and to pull (↓), and **Check before commit**.

![The Git dialog](images/git.png)

The app keeps up with what you do in your git tool. After a `git pull`, `git checkout` or `git commit`, the requests, open tabs and git status update by themselves; there's no need to restart. Unsaved edits in open tabs are kept.

## The commit check

**Check before commit** (in the Git dialog), or on the command line:

```bash
apitest check api-tests
```

It reports:
- `.apitest/` is tracked by git, or no longer ignored
- the value of a secret (your local secret values, OAuth tokens) appears in a file that would be committed, such as a token pasted into a request
- a secret whose value is still written in a shared file. Older collections kept secret values in the environment file; open and save the environment in the app to move the value to your computer.
- a file that still has merge conflict markers

It names the file and the variable, **never the value**. Exit code 1 when it finds something, so it works as a hook.

**As a pre-commit hook** (`.git/hooks/pre-commit`, made executable; on Windows, Git Bash runs it):

```sh
#!/bin/sh
npx apitest check api-tests || {
  echo "apitest check found something local in the commit (see above)."
  exit 1
}
```

With a hook manager such as Husky, `lefthook` or `pre-commit`, add `apitest check api-tests` as a pre-commit command.

## Merge conflicts

When two people change the same request, `git pull` (or a merge) can leave conflict markers in its YAML file:

```yaml
<<<<<<< HEAD
name: Get user by id
=======
name: Get one user
>>>>>>> origin/main
```

The app never reads such a file as if it were fine. It shows a **Merge conflict** banner naming the file, the request is left out of the sidebar until it is fixed, and the Git dialog marks it with **!**. To fix it:

1. Open the file in your editor.
2. Keep the lines you want and delete the `<<<<<<<`, `=======` and `>>>>>>>` lines.
3. Save. The request comes back in the app at once.
4. Finish the merge in your git tool (`git add`, `git commit`).

To avoid conflicts, keep one request per file (the app does this) and pull before you start editing a request someone else is working on.

## Running in CI

The CLI runs the same files. Secrets come from the CI system, never from the repository:

```yaml
# .github/workflows/api-tests.yml
- run: npx apitest run api-tests -e staging --var password=${{ secrets.API_PASSWORD }} -r junit -o reports
- run: npx apitest check api-tests
```

`{{$env.NAME}}` in a request or environment reads an environment variable of the CI machine directly.
