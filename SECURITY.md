# Security policy

## Supported versions

Security fixes land on the `main` branch and in the latest release.

## Report a vulnerability

Please report security problems privately. Do not open a public issue.

Use GitHub's private reporting: open the repository's **Security** tab and choose
**Report a vulnerability**, or go directly to
<https://github.com/RunPhantom/Run-Phantom/security/advisories/new>.

Include:

- what an attacker can do, and what they need (for example, a malicious web page
  the user visits, or a crafted trace);
- steps or a proof of concept to reproduce it;
- the commit or version you tested.

We aim to acknowledge a report within 3 working days and to share a fix plan
within 10 working days. We will credit you in the advisory unless you ask us not to.

## No login

There is no login: everybody with an account on the same computer can reach the
port, read the runs and start programs as you. Do not run Run Phantom on a shared
server.

## Scope

Run Phantom is a debugger and evaluation tool that runs on the user's machine. Its
daemon listens on `127.0.0.1` and stores traces and provider keys there. Issues we
especially want to hear about include:

- provider API keys reaching the browser, logs, exported traces or other storage
  outside the local secret store;
- a web page on another origin reading local data, or triggering provider calls
  or other actions through the daemon;
- script injection through captured trace content;
- path traversal or file writes through import, export or backup.
