A home move's lock request can name an abandoned move whose lock the destination may retire when no transfer or arrival uses it.
A destination that understands the field acknowledges a processed retirement without dropping transferred files; older destinations ignore the field and send no acknowledgment.
The abandon response can acknowledge that no arrival remains while reporting that its lock cleanup is still pending; older homes read the arrival acknowledgment alone.
