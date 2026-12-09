Adds the optional managed policy key `disableBuiltInBrowserEngine` to `ManagedPolicyValues` and `EffectivePolicy` (`docs/managed-policy.md`), carried by `inf:policy:get`, `inf:policy` and `inf:work:policy`.
An older side drops the key it does not know, so its view lists no row for it and its task browsers keep the built-in engine.
A newer side reads a report without the key as the key off.
