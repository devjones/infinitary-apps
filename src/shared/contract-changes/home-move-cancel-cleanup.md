The home-move abandon reply adds optional `cleanupComplete: true` after a Cancel finishes removing unfinished payloads.
An older origin ignores the field; a new origin keeps its Cancel receipt when an older destination replies without it.
