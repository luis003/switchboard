# Contributing

Contributions to function packs, validation, documentation and tests are welcome. Open an issue for substantial contract changes before implementing them.

- Use synthetic records and identifiers only. Never include employer/customer data, credentials, personal information, private URLs or exported production configuration.
- Run `npm test` and the relevant offline demo. Tests must not require network access or credentials.
- Preserve stable component identities and customer-owned fields. Reject unsupported behavior explicitly.
- Keep native form setup and optional extension installation distinct from schema readiness.
- Function-pack examples must state what they provide and what still needs implementation. Passing schema checks is not proof of operational workflow readiness.
- Do not publish installation journals, `.local` files or token-bearing diagnostics.

Self-managed deployments have no guaranteed support. The initial supported development environment is Node.js 22 or newer.
