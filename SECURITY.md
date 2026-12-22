# Security policy

Dockbase is a privileged control panel: it talks to the host Docker daemon and can create and remove containers. Treat any deployment of it as security-sensitive infrastructure.

## Reporting a vulnerability

Please do not open a public issue for security problems. Instead, use GitHub's private vulnerability reporting on this repository (Security → Report a vulnerability) or contact the maintainer listed on the repository page. Include a description, reproduction steps, and the version/commit you tested.

## Deployment guidance (current best practice)

- Put the panel behind HTTPS (reverse proxy or VPN); never expose it on plain HTTP. HTTPS is also required for passkey (WebAuthn) sign-in.
- Keep the panel behind a trusted network; the panel password or passkey is the only thing standing between a visitor and Docker control.
- Use a strong `PANEL_TOKEN` or the first-run setup password (minimum 8 characters, stored scrypt-hashed with mode `0600`; prefer a long unique password) and add a passkey for phishing-resistant sign-in.
- Restart and rotate the panel password if it is ever leaked; sign-in sessions expire after 7 days and the volume data survives only in `dockbase-panel-config`.

## Scope

In scope: the panel server (`server.js`), the web UI (`public/`), the installer scripts, and the Docker configuration. Out of scope: the database engines themselves (report those upstream), and deployments that ignored the guidance above.
