# Security Policy

This policy covers Stash: the code in this repository and the `savewithstash/stash` Docker image built from it.

## Supported versions

Only the latest release receives security fixes. Update to the newest `savewithstash/stash` image before reporting.

## Reporting a vulnerability

Report privately, never in a public issue, pull request or discussion. Either:

- Email: security@supersuryaansh.me
- GitHub: [open a private security advisory](https://github.com/savewithstash/stash/security/advisories/new)

Include:

- The Stash version (Docker image tag or `package.json` version) and how you run it (Docker, umbrelOS, StartOS, from source).
- What an attacker gains, and what access they need to start.
- Steps to reproduce, ideally from a fresh install.
- Whether you want credit in the release notes, and the name to use.

You should get a reply within a week. Vulnerabilities in the QVAC SDK or the models it runs belong with [tetherto/qvac](https://github.com/tetherto/qvac); issues in a platform package (umbrelOS, StartOS) can go to that package's repository, or here if you are not sure.
