# Security policy

Uptelier gives a browser a terminal on your computer, so security reports matter here. Thank you for looking.

## Report a problem

**Please don't open a public issue or pull request.** Use [private vulnerability reporting](https://github.com/gchen19/uptelier/security/advisories/new) (on GitHub: Security → Report a vulnerability). Only the maintainer sees it.

Useful to include:

- the version (`node lib/version.js` in the folder it runs from), the system, and the engine
- the settings that matter: `UPTELIER_HOST`, `UPTELIER_REQUIRE_TS_USER`, `UPTELIER_ALLOWED_HOSTS`, and what is in front of it. Leave out the rest of your `.env`.
- the steps, and what an attacker gains

Uptelier is maintained by one person in their spare time, so there is no guaranteed response time and no bounty. A confirmed problem is fixed first and then published as an advisory, with credit to you unless you'd rather not. Please give the fix time to come out before you write about it.

## Which versions get fixes

The latest release and `main`. Older releases don't get fixes of their own: update.

## What counts

The full threat model, with what is known and accepted, is in [security.md](../security.md). In short: **who can reach the port, and is let through by the settings, has a terminal as that user. That is what Uptelier is for.**

| A vulnerability | Known, or by design |
|---|---|
| Getting past the Host/Origin check, `UPTELIER_REQUIRE_TS_USER` or the administrator passphrase | There is no login, and anyone on a network you opened the port to gets a terminal |
| Another website reading from the dashboard or typing into it | A program that already runs as you can do what you can |
| A file, repository, transcript or terminal output that runs code in the dashboard or on the server | An agent runs a harmful command in its own terminal |
| Reading files the file browser should refuse | Uptelier put on the public internet without authentication in front |
| A sign-in answer sent to the wrong program | What [security.md](../security.md) lists as still open, unless you found a worse consequence |

Problems in a bundled library count if they can be reached through Uptelier. If not, please report them to that project.
