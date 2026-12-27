---
name: guard-optional-settings
description: Diagnose a settings page that fails to mount when an optional capability is unavailable.
---

# Guard optional settings

Use this procedure only when the application contract explicitly identifies an
unsupported capability. An empty response, a timeout, or an access error is not
evidence that a feature is unavailable.

1. Reproduce the mount failure with the original component. Identify the
   documented unsupported-capability result at the boundary where settings
   are read. Keep authentication and access checks intact.
2. Keep optional controls unavailable until the read succeeds. Populate them
   from the confirmed values, preserving explicit `false` values. Do not
   persist defaults while loading or when the capability is absent.
3. On the documented unsupported result, keep the rest of the page usable and
   explain why these settings are unavailable. Send all other errors through
   the existing error path so users and monitoring can see the failure.
4. Verify the unavailable and supported paths separately. Inject an unrelated
   error and check that it is still observable. Confirm a cold page load on
   each affected target before claiming runtime acceptance.

Stop if the contract is ambiguous. If a previously supported setting stops
working or an unrelated error disappears, restore the previous behavior and
keep this advice out of the active skill set until reviewed again.

## Evidence and scope

An isolated component exercise reproduced a mount failure before the change.
The repaired behavior passed three frozen replays, three held-out checks and
three error mutations. Reintroducing the original failure triggered rollback
to the prior state. The exercise tested a concrete implementation of this
pattern, not automated application of this text or behavior on a native device.

This is a project candidate. It is not automatically installed. To withdraw it,
restore the previous skill pointer, or remove the registration if none existed.
