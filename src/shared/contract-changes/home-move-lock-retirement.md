A home move's lock request can name an abandoned move whose lock the destination may retire when no arrival uses it, including when reusable partial files remain.
A destination that understands the field acknowledges a processed retirement without dropping transferred files; older destinations ignore the field and send no acknowledgment.
The abandon response can acknowledge that no arrival remains while reporting that its lock cleanup is still pending; older homes read the arrival acknowledgment alone.
A lock request can also name all deferred retirements for its destination. A supporting destination acknowledges each processed ID before offering a key and retries any exclusive lock left by an abandoned arrival, even if the sender has no retirement receipt.
