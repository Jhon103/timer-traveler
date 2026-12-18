# Security Policy

## Supported Versions

Security fixes are applied to the latest minor release on the `main` branch.

| Version | Supported |
| --- | --- |
| `0.4.x` | Yes |
| `< 0.4.0` | No |

## Reporting a Vulnerability

If you discover a security vulnerability (such as path traversal, symlink escape, command injection in the installer, or workspace containment bypass in the MCP server or hook runner), please do not open a public issue with exploit details.

Instead, report it privately via GitHub Security Advisories on the repository:
https://github.com/Jhon103/timer-traveler/security/advisories/new

Include:
- Affected component (`core`, `mcp`, `hooks`, `installer`, `cli`, or `opencode`)
- Reproduction steps or minimal proof of concept
- Operating system and Node.js version

We will acknowledge the report and work on a fix as promptly as possible.
