---
"@pipedog/runner": patch
---

`@pipedog/transport-sip` is now a regular dependency instead of an optional peer. The runner imports
its `SIPMediaEncryption` setting at load time, as upstream does, so without the package installed the
runner failed to load.
