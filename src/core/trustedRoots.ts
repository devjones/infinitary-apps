import { X509Certificate } from "node:crypto";
import { getCACertificates, setDefaultCACertificates } from "node:tls";

/**
 * This computer's trusted certificate list. Claude's usage reporting, the
 * usage report's collectors and Amazon Bedrock pass it on each connection;
 * `trustComputerRootsByDefault` makes it the default for every other
 * connection that names no list of its own.
 */

/**
 * Node's codes for a connection that failed while it was being made secure:
 * the server's certificate is not one this computer trusts, or the server
 * turned away the client certificate it was sent or missed.
 */
const SECURE_FAILURE =
  /^(?:ERR_SSL_|ERR_TLS_|UNABLE_TO_)|CERT|CRL|^(?:INVALID_CA|INVALID_PURPOSE|PATH_LENGTH_EXCEEDED|HOSTNAME_MISMATCH)$/;

/** Why a request that got no answer failed: it never connected securely, or never connected. */
export function collectorFailureOf(error: unknown): "secure-connection" | "unreachable" {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && SECURE_FAILURE.test(code)
    ? "secure-connection"
    : "unreachable";
}

let readSystemRoots: () => readonly string[] = () => getCACertificates("system");
let systemRoots: { pem: string; endsAt: number }[] | undefined;

/**
 * The computer's trusted list as Claude's client builds it: Node's own list,
 * with any `NODE_EXTRA_CA_CERTS`, and the system's, leaving out system
 * certificates past their end date. Node reads the system's list once per
 * process and keeps it, so a certificate the computer trusts only after the
 * app started is not seen until the app starts again.
 */
export function computerRoots(now = Date.now()): string[] {
  if (!systemRoots) {
    let system: readonly string[] = [];
    try {
      system = readSystemRoots();
    } catch {
      // A system list that cannot be read leaves Node's own.
    }
    systemRoots = system.flatMap((pem) => {
      try {
        return [{ pem, endsAt: new X509Certificate(pem).validToDate.getTime() }];
      } catch {
        return [];
      }
    });
  }
  const current = systemRoots.filter((root) => root.endsAt > now).map((root) => root.pem);
  // Built from Node's own parts, never its default: once
  // `trustComputerRootsByDefault` has set the default, it holds the system
  // list as read at start, expired roots included.
  return [...new Set([...getCACertificates("bundled"), ...getCACertificates("extra"), ...current])];
}

/**
 * Makes the computer's trusted list the default for every TLS connection this
 * process makes afterwards that names no list of its own. The platform fetch
 * is the one that matters: Pi's ChatGPT sign-in, the allowance readers and
 * GitHub's requests go through it with no list. Node's own default is its
 * bundled list alone, which refuses a company proxy whose root only the
 * computer trusts, and a packaged app's fuses strip `NODE_EXTRA_CA_CERTS`,
 * so the app sets the default itself. A connection that names its own list,
 * such as a custom API's bundled roots, is unchanged. The list is read once,
 * so a root that expires while the app runs stays in the default until it
 * starts again; `computerRoots` still leaves it out. Returns false and leaves
 * the default as it was when the runtime cannot set it.
 */
export function trustComputerRootsByDefault(now = Date.now()): boolean {
  try {
    setDefaultCACertificates(computerRoots(now));
    return true;
  } catch {
    return false;
  }
}

/** Stands a list in for the system's, or restores the real one with none. */
export function useSystemRootsForTests(read?: () => readonly string[]): void {
  readSystemRoots = read ?? (() => getCACertificates("system"));
  systemRoots = undefined;
}
